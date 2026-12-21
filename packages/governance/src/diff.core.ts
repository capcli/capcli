import {
  type ApplyResult,
  type ChangeClass,
  type Diagnostic,
  type Principal,
  type RegistryCellEntry,
  type RegistryJson,
  type ResourceSpec,
  type RiskCard,
  type RuntimeEnv,
  type SchemaNode,
  cmpLex,
  createCapcliError,
  createDiagnostic,
  hasOwn,
} from "@capcli/protocol";
import { jcsStr } from "./contracts-dts.core";
import { goldenFixtureMapCore } from "./graph-checks.core";
import { classifySchemaChangeCore, classifyViewChangeCore, diffTransitions, setDelta } from "./schema-diff.core";

interface DeltaAcc {
  readonly authority: readonly string[];
  readonly egress: readonly string[];
  readonly loosening: boolean;
  readonly tightening: boolean;
  readonly additiveSurface: boolean;
}

const EMPTY_DELTA: DeltaAcc = { authority: [], egress: [], loosening: false, tightening: false, additiveSurface: false };
const EMPTY_OBJ_SCHEMA: SchemaNode = { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} };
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
      authority: Object.entries(next.cells).flatMap(([cid, c]) => c.required_rights.map((r) => `+right:${cid}:${r}`)),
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
  if (jcsStr(pSpec.schema) !== jcsStr(nSpec.schema)) {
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

const diffCell = (cid: string, pCell: RegistryCellEntry | undefined, nCell: RegistryCellEntry): DeltaAcc => {
  if (pCell === undefined)
    return { ...EMPTY_DELTA, additiveSurface: true, authority: nCell.required_rights.map((r) => `+right:${cid}:${r}`) };
  let acc: DeltaAcc = { ...EMPTY_DELTA, additiveSurface: nCell.schema_ver > pCell.schema_ver };
  if (nCell.schema_ver < pCell.schema_ver)
    acc = mergeDelta(acc, { tightening: true, authority: [`schema_ver_down:${cid}:${pCell.schema_ver}->${nCell.schema_ver}`] });
  if (jcsStr(pCell.concurrency) !== jcsStr(nCell.concurrency))
    acc = mergeDelta(acc, { tightening: true, authority: [`concurrency_changed:${cid}`] });
  if (pCell.turn_budget_ceiling !== nCell.turn_budget_ceiling)
    acc = mergeDelta(acc, { tightening: true, authority: [`turn_budget_ceiling:${cid}`] });
  if (jcsStr(pCell.state_schema ?? null) !== jcsStr(nCell.state_schema ?? null)) {
    if (nCell.schema_ver === pCell.schema_ver) acc = mergeDelta(acc, { loosening: true, authority: [`state_schema_unbumped:${cid}`] });
    else {
      const sc = classifySchemaChangeCore(pCell.state_schema ?? EMPTY_OBJ_SCHEMA, nCell.state_schema ?? EMPTY_OBJ_SCHEMA);
      acc = mergeDelta(acc, { tightening: sc === "tightening", loosening: sc === "loosening" });
    }
  }
  const md = setDelta(Object.keys(pCell.messages), Object.keys(nCell.messages));
  const sd = setDelta(Object.keys(pCell.subscribes), Object.keys(nCell.subscribes));
  const rd = setDelta(pCell.required_rights, nCell.required_rights);
  acc = mergeDelta(acc, {
    tightening: md.removed.length > 0 || sd.removed.length > 0 || rd.removed.length > 0,
    loosening: rd.added.length > 0,
    additiveSurface: md.added.length > 0 || sd.added.length > 0,
    authority: [
      ...md.removed.map((m) => `-msg:${cid}.${m}`),
      ...sd.removed.map((s) => `-sub:${cid}.${s}`),
      ...rd.added.map((r) => `+right:${cid}:${r}`),
      ...rd.removed.map((r) => `-right:${cid}:${r}`),
    ],
  });
  for (const [msg, nSpec] of Object.entries(nCell.messages).sort(([a], [b]) => cmpLex(a, b))) {
    if (pCell.messages[msg] !== undefined) acc = mergeDelta(acc, diffHandlerSpec(`${cid}.${msg}`, pCell.messages[msg], nSpec));
  }
  for (const [sub, nSub] of Object.entries(nCell.subscribes).sort(([a], [b]) => cmpLex(a, b))) {
    if (pCell.subscribes[sub] !== undefined) acc = mergeDelta(acc, diffHandlerSpec(`${cid}.${sub}`, pCell.subscribes[sub], nSub));
  }
  return acc;
};

const diffResource = (rid: string, p: ResourceSpec | undefined, n: ResourceSpec | undefined): DeltaAcc => {
  if (p === undefined && n !== undefined)
    return { ...EMPTY_DELTA, additiveSurface: true, egress: [`+resource:${rid}`, ...n.vault_refs.map((v) => `+vault:${v}`)] };
  if (p !== undefined && n === undefined)
    return { ...EMPTY_DELTA, tightening: true, egress: [`-resource:${rid}`, ...p.vault_refs.map((v) => `-vault:${v}`)] };
  if (p === undefined || n === undefined) return EMPTY_DELTA;
  let acc = EMPTY_DELTA;
  if (p.http.baseUrlRef !== n.http.baseUrlRef)
    acc = mergeDelta(acc, { tightening: true, egress: [`endpoint:${rid}:${p.http.baseUrlRef}->${n.http.baseUrlRef}`] });
  const od = setDelta(Object.keys(p.operations), Object.keys(n.operations));
  const vd = setDelta(p.vault_refs, n.vault_refs);
  acc = mergeDelta(acc, {
    additiveSurface: od.added.length > 0,
    tightening: od.removed.length > 0 || vd.removed.length > 0,
    loosening: vd.added.length > 0,
    egress: [
      ...od.added.map((op) => `+op:${rid}.${op}`),
      ...od.removed.map((op) => `-op:${rid}.${op}`),
      ...vd.added.map((v) => `+vault:${v}`),
      ...vd.removed.map((v) => `-vault:${v}`),
    ],
  });
  if (jcsStr(p.webhook ?? null) !== jcsStr(n.webhook ?? null)) {
    if (n.webhook === undefined) return mergeDelta(acc, { tightening: true, egress: [`-webhook:${rid}`] });
    return p.webhook === undefined
      ? mergeDelta(acc, { loosening: true, egress: [`+webhook:${rid}`] })
      : mergeDelta(acc, { tightening: true, egress: [`webhook_changed:${rid}`] });
  }
  return acc;
};

const diffSystemManifest = (prev: RegistryJson | null, next: RegistryJson): DeltaAcc => {
  if (prev === null) return EMPTY_DELTA;
  const authority: string[] = [];
  let loosening = false;
  let tightening = false;
  if (jcsStr(prev.limits) !== jcsStr(next.limits)) {
    loosening = true;
    authority.push("system_limits_changed");
  }
  if (prev.blobs.strict_blob_isolation && !next.blobs.strict_blob_isolation) {
    loosening = true;
    authority.push("blob_isolation_disabled");
  } else if (jcsStr(prev.blobs) !== jcsStr(next.blobs)) {
    tightening = !prev.blobs.strict_blob_isolation && next.blobs.strict_blob_isolation;
    loosening = !tightening;
    authority.push("blob_policy_changed");
  }
  return { authority, egress: [], loosening, tightening, additiveSurface: false };
};

function analyzeDelta(prev: RegistryJson | null, next: RegistryJson): DeltaAcc {
  let acc = mergeDelta(diffViews(prev, next), diffSystemManifest(prev, next));
  for (const [cid, nCell] of Object.entries(next.cells).sort(([a], [b]) => cmpLex(a, b))) {
    acc = mergeDelta(acc, diffCell(cid, prev?.cells[cid], nCell));
  }
  for (const rid of [...new Set([...Object.keys(prev?.resources ?? {}), ...Object.keys(next.resources)])].sort(cmpLex)) {
    acc = mergeDelta(acc, diffResource(rid, prev?.resources[rid], next.resources[rid]));
  }
  return { ...acc, authority: [...acc.authority].sort(cmpLex), egress: [...acc.egress].sort(cmpLex) };
}

const diffGoldenNames = (prev: RegistryJson | null, next: RegistryJson): readonly string[] => {
  if (prev === null) return [];
  const nextMap = goldenFixtureMapCore(next);
  return [...goldenFixtureMapCore(prev).entries()]
    .filter(([k, p]) => {
      const n = nextMap.get(k);
      return n === undefined || jcsStr(p) !== jcsStr(n);
    })
    .map(([k]) => k)
    .sort(cmpLex);
};

export const checkGoldenDiffCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly Diagnostic[] =>
  diffGoldenNames(prevRegistry, nextRegistry).map((name) =>
    createDiagnostic("E_APPROVAL_REQUIRED", `golden fixture ${name} modified or removed`, "caller", undefined, undefined, "capcli apply"),
  );

export function classifyBundleDiffCore(prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): ChangeClass {
  if (prevRegistry === null) return "additive_surface";
  if (
    Object.entries(prevRegistry.cells).some(
      ([id, prev]) => !hasOwn(nextRegistry.cells, id) || (!prev.retired && nextRegistry.cells[id]?.retired === true),
    )
  )
    return "retire";
  if (checkGoldenDiffCore(prevRegistry, nextRegistry).length > 0) return "golden_edit";
  const delta = analyzeDelta(prevRegistry, nextRegistry);
  if (delta.loosening) return "loosening";
  if (delta.tightening) return "tightening";
  return delta.additiveSurface ? "additive_surface" : "additive_test";
}

export const computeChangedCellIdsCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly string[] => {
  const prevCells = prevRegistry?.cells ?? {};
  return [...new Set([...Object.keys(prevCells), ...Object.keys(nextRegistry.cells)])].sort(cmpLex).filter((id) => {
    const p = prevCells[id];
    const n = nextRegistry.cells[id];
    return p === undefined || n === undefined || jcsStr(p) !== jcsStr(n);
  });
};

export function assertBaseBundleCasCore(actualBaseSha: string | null, expectedBaseSha: string | null | undefined): void {
  if (expectedBaseSha !== undefined && actualBaseSha !== expectedBaseSha) {
    throw createCapcliError(
      "E_CAS_DRIFT",
      `active bundle ${actualBaseSha ?? "none"} drifted from expected ${expectedBaseSha ?? "none"}`,
      "caller",
    );
  }
}

export function evaluateApplyGateMatrixCore(
  changeClass: ChangeClass,
  env: RuntimeEnv,
  principal: Principal,
  hasAuthorityOrEgressDelta: boolean,
): "auto" | "confirm" {
  if (changeClass === "loosening" && hasAuthorityOrEgressDelta) return "confirm";
  if (hasAuthorityOrEgressDelta && !(env === "dev" && principal === "human")) return "confirm";
  if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
  if (changeClass === "additive_surface") return env === "prod" ? "confirm" : "auto";
  return env === "dev" && principal === "human" ? "auto" : "confirm";
}

export const buildSemanticRiskCardCore = (
  prevRegistry: RegistryJson | null,
  nextRegistry: RegistryJson,
  affectedCells: number,
): RiskCard => {
  const delta = analyzeDelta(prevRegistry, nextRegistry);
  return {
    authority_delta: delta.authority,
    egress_delta: delta.egress,
    golden_changed: [...diffGoldenNames(prevRegistry, nextRegistry)],
    affected_cells: affectedCells,
  };
};

export const buildApplyDecisionCore = (
  bundleSha: string,
  changeClass: ChangeClass,
  outcome: ApplyResult["outcome"],
  riskCard: RiskCard,
  pendingId?: string | undefined,
  snapshotId?: string | undefined,
): ApplyResult => ({
  outcome,
  bundle_sha256: bundleSha,
  change_class: changeClass,
  risk_card: riskCard,
  ...(pendingId !== undefined ? { pending_id: pendingId } : {}),
  ...(snapshotId !== undefined ? { snapshot_id: snapshotId } : {}),
});

export function assertPendingApplyQuotaCore(pendingForRoot: number, maxPending: number): void {
  if (pendingForRoot >= maxPending) {
    throw createCapcliError(
      "E_QUEUE_FULL",
      `pending applies ${pendingForRoot} reached cap ${maxPending}`,
      "caller",
      pendingForRoot,
      maxPending,
    );
  }
}
