import {
  type ApplyResult,
  type ChangeClass,
  type Diagnostic,
  type JcsValue,
  type Principal,
  type RegistryJson,
  type RegistryViewColumn,
  type RiskCard,
  type RuntimeEnv,
  type SchemaNode,
  createCapcliError,
  createDiagnostic,
} from "@capcli/protocol";
import { cmpLex, hasOwn } from "@capcli/protocol";
import { jcsStr } from "./contracts-dts.core";
import { goldenFixtureMapCore } from "./graph-checks.core";

type ChangeDirection = "tightening" | "loosening" | "same";

interface DeltaReport {
  readonly authority: readonly string[];
  readonly egress: readonly string[];
  readonly loosening: boolean;
  readonly tightening: boolean;
  readonly additiveSurface: boolean;
}

const setDelta = (
  prev: readonly string[],
  next: readonly string[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } => {
  const p = new Set(prev);
  const n = new Set(next);
  return { added: [...n].filter((x) => !p.has(x)).sort(cmpLex), removed: [...p].filter((x) => !n.has(x)).sort(cmpLex) };
};

const createFingerprinter = (): ((value: JcsValue | object) => string) => {
  const cache = new Map<JcsValue | object, string>();
  return (value: JcsValue | object): string => {
    const hit = cache.get(value);
    if (hit !== undefined) return hit;
    const fp = jcsStr(value);
    cache.set(value, fp);
    return fp;
  };
};

const unwrapSchema = (node: SchemaNode): SchemaNode =>
  node.kind === "optional" || node.kind === "nullable" ? unwrapSchema(node.inner) : node;

const isNullableSchema = (node: SchemaNode): boolean =>
  node.kind === "nullable" || (node.kind === "optional" && isNullableSchema(node.inner));

function classifySchemaChangeCore(prev: SchemaNode, next: SchemaNode): ChangeDirection {
  if (!isNullableSchema(prev) && isNullableSchema(next)) return "loosening";
  if (isNullableSchema(prev) && !isNullableSchema(next)) return "tightening";
  const p = unwrapSchema(prev);
  const n = unwrapSchema(next);
  if (p.kind === "enum" && n.kind === "enum") {
    const oldVals = new Set(p.values);
    const added = n.values.filter((v) => !oldVals.has(v));
    const newVals = new Set(n.values);
    const removed = p.values.filter((v) => !newVals.has(v));
    if (added.length > 0 && removed.length === 0) return "loosening";
    return "tightening";
  }
  if (p.kind === "object" && n.kind === "object") {
    let verdict: ChangeDirection = "same";
    const pProps = new Set(Object.keys(p.properties));
    const nProps = new Set(Object.keys(n.properties));
    if ([...pProps].some((k) => !nProps.has(k))) return "tightening";
    const prevRequired = new Set(p.required.filter((k) => hasOwn(p.properties, k)));
    const nextRequired = new Set(n.required.filter((k) => hasOwn(n.properties, k)));
    for (const k of nextRequired) {
      const pk = p.properties[k];
      if (!prevRequired.has(k) && pk !== undefined && unwrapSchema(pk).kind !== "optional") verdict = "tightening";
    }
    for (const k of prevRequired) if (!nextRequired.has(k)) verdict = "loosening";
    if ([...nProps].some((k) => !pProps.has(k))) verdict = "loosening";
    for (const k of nProps) {
      const pk = p.properties[k];
      const nk = n.properties[k];
      if (pk === undefined || nk === undefined) continue;
      const sub = classifySchemaChangeCore(pk, nk);
      if (sub === "tightening") return "tightening";
      if (sub === "loosening") verdict = "loosening";
    }
    return verdict;
  }
  if (p.kind === "array" && n.kind === "array") return classifySchemaChangeCore(p.items, n.items);
  if (p.kind === "primitive" && n.kind === "primitive") {
    if (p.primitive === n.primitive) return "same";
    return p.primitive === "int" && n.primitive === "number" ? "loosening" : "tightening";
  }
  if (p.kind === "literal" && n.kind === "literal") return p.value === n.value ? "same" : "tightening";
  return "tightening";
}

function diffTransitions(
  label: string,
  pTrans: readonly (readonly [string, string])[],
  nTrans: readonly (readonly [string, string])[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } {
  const pKeys = new Set(pTrans.map((t) => `${t[0]}->${t[1]}`));
  const nKeys = new Set(nTrans.map((t) => `${t[0]}->${t[1]}`));
  return {
    added: [...nKeys]
      .filter((k) => !pKeys.has(k))
      .sort(cmpLex)
      .map((k) => `+transition:${label}:${k}`),
    removed: [...pKeys]
      .filter((k) => !nKeys.has(k))
      .sort(cmpLex)
      .map((k) => `-transition:${label}:${k}`),
  };
}

const classifyViewChangeCore = (prevCols: readonly RegistryViewColumn[], nextCols: readonly RegistryViewColumn[]): ChangeDirection => {
  const pNames = new Set(prevCols.map((c) => c.name));
  const nNames = new Set(nextCols.map((c) => c.name));
  if ([...pNames].some((k) => !nNames.has(k))) return "tightening";
  if ([...nNames].some((k) => !pNames.has(k))) return "loosening";
  const pMap = new Map(prevCols.map((c) => [c.name, c]));
  for (const col of nextCols) {
    const p = pMap.get(col.name);
    if (p === undefined) continue;
    if (p.type !== col.type || p.field_class !== col.field_class) return "tightening";
  }
  return "same";
};

function analyzeDelta(prev: RegistryJson | null, next: RegistryJson): DeltaReport {
  const fp = createFingerprinter();
  const prevCells = prev?.cells ?? {};
  const prevRes = prev?.resources ?? {};
  const authority: string[] = [];
  const egress: string[] = [];
  let loosening = false;
  let tightening = false;
  let additiveSurface = false;
  if (prev === null) {
    additiveSurface = Object.keys(next.cells).length > 0 || Object.keys(next.resources).length > 0;
    for (const [cid, nCell] of Object.entries(next.cells)) authority.push(...nCell.required_rights.map((r) => `+right:${cid}:${r}`));
    for (const rid of Object.keys(next.resources)) egress.push(`+resource:${rid}`);
  } else {
    const prevViews = prev.views;
    for (const vid of Object.keys(next.views)) if (!hasOwn(prevViews, vid)) additiveSurface = true;
    for (const vid of Object.keys(prevViews)) {
      const nv = next.views[vid];
      if (nv === undefined) {
        tightening = true;
        authority.push(`-view:${vid}`);
        continue;
      }
      const vc = classifyViewChangeCore(prevViews[vid]?.columns ?? [], nv.columns);
      if (vc === "tightening") {
        tightening = true;
        authority.push(`view_tightened:${vid}`);
      } else if (vc === "loosening") {
        additiveSurface = true;
        authority.push(`view_added_cols:${vid}`);
      }
    }
  }
  for (const [cid, nCell] of Object.entries(next.cells).sort(([a], [b]) => cmpLex(a, b))) {
    const pCell = prevCells[cid];
    if (pCell === undefined) {
      additiveSurface = true;
      authority.push(...nCell.required_rights.map((r) => `+right:${cid}:${r}`));
      continue;
    }
    if (nCell.schema_ver > pCell.schema_ver) additiveSurface = true;
    if (nCell.schema_ver < pCell.schema_ver) {
      tightening = true;
      authority.push(`schema_ver_down:${cid}:${pCell.schema_ver}->${nCell.schema_ver}`);
    }
    if (fp(pCell.concurrency) !== fp(nCell.concurrency)) {
      tightening = true;
      authority.push(`concurrency_changed:${cid}`);
    }
    if (fp(pCell.lifecycle) !== fp(nCell.lifecycle)) {
      tightening = true;
      authority.push(`lifecycle_changed:${cid}`);
    }
    if (fp(pCell.state_schema ?? null) !== fp(nCell.state_schema ?? null)) {
      if (nCell.schema_ver === pCell.schema_ver) {
        loosening = true;
        authority.push(`state_schema_unbumped:${cid}`);
      } else {
        const sc = classifySchemaChangeCore(
          pCell.state_schema ?? { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} },
          nCell.state_schema ?? { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} },
        );
        if (sc === "tightening") tightening = true;
        else if (sc === "loosening") loosening = true;
      }
    }
    const md = setDelta(Object.keys(pCell.messages), Object.keys(nCell.messages));
    if (md.removed.length > 0) {
      tightening = true;
      authority.push(...md.removed.map((m) => `-msg:${cid}.${m}`));
    }
    if (md.added.length > 0) additiveSurface = true;
    const sd = setDelta(Object.keys(pCell.subscribes), Object.keys(nCell.subscribes));
    if (sd.removed.length > 0) {
      tightening = true;
      authority.push(...sd.removed.map((s) => `-sub:${cid}.${s}`));
    }
    if (sd.added.length > 0) additiveSurface = true;
    const rd = setDelta(pCell.required_rights, nCell.required_rights);
    if (rd.added.length > 0) {
      loosening = true;
      authority.push(...rd.added.map((r) => `+right:${cid}:${r}`));
    }
    if (rd.removed.length > 0) {
      tightening = true;
      authority.push(...rd.removed.map((r) => `-right:${cid}:${r}`));
    }
    for (const [msg, nSpec] of Object.entries(nCell.messages).sort(([a], [b]) => cmpLex(a, b))) {
      const pSpec = pCell.messages[msg];
      if (pSpec === undefined) continue;
      if (fp(pSpec.schema) !== fp(nSpec.schema)) {
        const sc = classifySchemaChangeCore(pSpec.schema, nSpec.schema);
        if (sc === "tightening") tightening = true;
        else if (sc === "loosening") loosening = true;
      }
      if (pSpec.require_clean && !nSpec.require_clean) {
        loosening = true;
        authority.push(`taint_relaxed:${cid}.${msg}`);
      }
      if (!pSpec.require_clean && nSpec.require_clean) {
        tightening = true;
        authority.push(`taint_tightened:${cid}.${msg}`);
      }
      if (pSpec.require_right !== nSpec.require_right) {
        if (pSpec.require_right === undefined) loosening = true;
        else tightening = true;
        authority.push(`msg_right:${cid}.${msg}:${pSpec.require_right ?? "none"}->${nSpec.require_right ?? "none"}`);
      }
      const td = diffTransitions(`${cid}.${msg}`, pSpec.transitions ?? [], nSpec.transitions ?? []);
      if (td.added.length > 0) {
        loosening = true;
        authority.push(...td.added);
      }
      if (td.removed.length > 0) {
        tightening = true;
        authority.push(...td.removed);
      }
    }
    for (const [sub, nSub] of Object.entries(nCell.subscribes).sort(([a], [b]) => cmpLex(a, b))) {
      const pSub = pCell.subscribes[sub];
      if (pSub === undefined) continue;
      if (fp(pSub.schema) !== fp(nSub.schema)) {
        const sc = classifySchemaChangeCore(pSub.schema, nSub.schema);
        if (sc === "tightening") tightening = true;
        else if (sc === "loosening") loosening = true;
      }
      if (pSub.require_clean && !nSub.require_clean) {
        loosening = true;
        authority.push(`taint_relaxed:${cid}.${sub}`);
      }
      if (!pSub.require_clean && nSub.require_clean) {
        tightening = true;
        authority.push(`taint_tightened:${cid}.${sub}`);
      }
      const std = diffTransitions(`${cid}.${sub}`, pSub.transitions ?? [], nSub.transitions ?? []);
      if (std.added.length > 0) {
        loosening = true;
        authority.push(...std.added);
      }
      if (std.removed.length > 0) {
        tightening = true;
        authority.push(...std.removed);
      }
    }
  }
  const resIds = [...new Set([...Object.keys(prevRes), ...Object.keys(next.resources)])].sort(cmpLex);
  for (const rid of resIds) {
    const p = prevRes[rid];
    const n = next.resources[rid];
    if (p === undefined && n !== undefined) {
      additiveSurface = true;
      egress.push(`+resource:${rid}`, ...n.vault_refs.map((v) => `+vault:${v}`));
      continue;
    }
    if (p !== undefined && n === undefined) {
      tightening = true;
      egress.push(`-resource:${rid}`, ...p.vault_refs.map((v) => `-vault:${v}`));
      continue;
    }
    if (p === undefined || n === undefined) continue;
    if (p.http.baseUrlRef !== n.http.baseUrlRef) {
      tightening = true;
      egress.push(`endpoint:${rid}:${p.http.baseUrlRef}->${n.http.baseUrlRef}`);
    }
    const od = setDelta(Object.keys(p.operations), Object.keys(n.operations));
    if (od.added.length > 0) {
      additiveSurface = true;
      egress.push(...od.added.map((op) => `+op:${rid}.${op}`));
    }
    if (od.removed.length > 0) {
      tightening = true;
      egress.push(...od.removed.map((op) => `-op:${rid}.${op}`));
    }
    const vd = setDelta(p.vault_refs, n.vault_refs);
    if (vd.added.length > 0) {
      loosening = true;
      egress.push(...vd.added.map((v) => `+vault:${v}`));
    }
    if (vd.removed.length > 0) {
      tightening = true;
      egress.push(...vd.removed.map((v) => `-vault:${v}`));
    }
    if (fp(p.webhook ?? null) !== fp(n.webhook ?? null)) {
      if (n.webhook === undefined) {
        tightening = true;
        egress.push(`-webhook:${rid}`);
      } else if (p.webhook === undefined) {
        loosening = true;
        egress.push(`+webhook:${rid}`);
      } else {
        tightening = true;
        egress.push(`webhook_changed:${rid}`);
      }
    }
  }
  return { authority: [...authority].sort(cmpLex), egress: [...egress].sort(cmpLex), loosening, tightening, additiveSurface };
}

const diffGoldenNames = (prev: RegistryJson | null, next: RegistryJson): readonly string[] => {
  if (prev === null) return [];
  const fp = createFingerprinter();
  const nextMap = goldenFixtureMapCore(next);
  return [...goldenFixtureMapCore(prev).entries()]
    .filter(([k, p]) => {
      const n = nextMap.get(k);
      return n === undefined || fp(p) !== fp(n);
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
  const fp = createFingerprinter();
  const prevCells = prevRegistry?.cells ?? {};
  return [...new Set([...Object.keys(prevCells), ...Object.keys(nextRegistry.cells)])].sort(cmpLex).filter((id) => {
    const p = prevCells[id];
    const n = nextRegistry.cells[id];
    return p === undefined || n === undefined || fp(p) !== fp(n);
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
