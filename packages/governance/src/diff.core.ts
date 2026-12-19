import {
  type ApplyResult,
  type ChangeClass,
  type Diagnostic,
  type Principal,
  type RegistryFixtureEntry,
  type RegistryJson,
  type RiskCard,
  type RuntimeEnv,
  createCapcliError,
  createDiagnostic,
} from "@capcli/protocol";
import { cmpStr, jcsStr } from "./contracts.core";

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
  return { added: [...n].filter((x) => !p.has(x)).sort(cmpStr), removed: [...p].filter((x) => !n.has(x)).sort(cmpStr) };
};

const goldenMap = (reg: RegistryJson): ReadonlyMap<string, RegistryFixtureEntry> =>
  new Map(
    Object.entries(reg.cells).flatMap(([cid, cell]) =>
      cell.fixtures.filter((f) => f.golden).map((f): readonly [string, RegistryFixtureEntry] => [`${cid}.${f.name}`, f]),
    ),
  );

const diffGoldenNames = (prev: RegistryJson | null, next: RegistryJson): readonly string[] => {
  if (prev === null) return [];
  const nextMap = goldenMap(next);
  return [...goldenMap(prev).entries()]
    .filter(([k, p]) => {
      const n = nextMap.get(k);
      return n === undefined || jcsStr(p) !== jcsStr(n);
    })
    .map(([k]) => k)
    .sort(cmpStr);
};

function analyzeDelta(prev: RegistryJson | null, next: RegistryJson): DeltaReport {
  const prevCells = prev?.cells ?? {};
  const prevRes = prev?.resources ?? {};
  const authority: string[] = [];
  const egress: string[] = [];
  let loosening = false;
  let tightening = false;
  const prevViews = prev?.views ?? {};
  let additiveSurface = prev === null || Object.keys(next.views).some((k) => !(k in prevViews));
  if (
    prev !== null &&
    Object.entries(prevViews).some(([vid, pv]) => {
      const nv = next.views[vid];
      return nv === undefined || jcsStr(pv) !== jcsStr(nv);
    })
  )
    loosening = true;
  for (const [cid, nCell] of Object.entries(next.cells).sort(([a], [b]) => cmpStr(a, b))) {
    const pCell = prevCells[cid];
    if (pCell === undefined) {
      additiveSurface = true;
      authority.push(...nCell.required_rights.map((r) => `+right:${cid}:${r}`));
      continue;
    }
    if (nCell.schema_ver > pCell.schema_ver) additiveSurface = true;
    if (nCell.schema_ver < pCell.schema_ver) loosening = true;
    if (jcsStr(pCell.concurrency) !== jcsStr(nCell.concurrency) || jcsStr(pCell.lifecycle) !== jcsStr(nCell.lifecycle)) loosening = true;
    if (jcsStr(pCell.state_schema) !== jcsStr(nCell.state_schema)) loosening = true;
    if (setDelta(Object.keys(pCell.messages), Object.keys(nCell.messages)).removed.length > 0) loosening = true;
    if (setDelta(Object.keys(pCell.subscribes), Object.keys(nCell.subscribes)).removed.length > 0) loosening = true;
    const rd = setDelta(pCell.required_rights, nCell.required_rights);
    if (rd.added.length > 0) {
      loosening = true;
      authority.push(...rd.added.map((r) => `+right:${cid}:${r}`));
    }
    if (rd.removed.length > 0) {
      tightening = true;
      authority.push(...rd.removed.map((r) => `-right:${cid}:${r}`));
    }
    for (const [msg, nSpec] of Object.entries(nCell.messages).sort(([a], [b]) => cmpStr(a, b))) {
      const pSpec = pCell.messages[msg];
      if (pSpec === undefined) {
        additiveSurface = true;
        continue;
      }
      if (jcsStr(pSpec.schema) !== jcsStr(nSpec.schema)) loosening = true;
      if (pSpec.require_clean && !nSpec.require_clean) {
        loosening = true;
        authority.push(`taint_relaxed:${cid}.${msg}`);
      }
      if (!pSpec.require_clean && nSpec.require_clean) {
        tightening = true;
        authority.push(`taint_tightened:${cid}.${msg}`);
      }
      if (pSpec.require_right !== nSpec.require_right) {
        if (pSpec.require_right === undefined) tightening = true;
        else loosening = true;
        authority.push(`msg_right:${cid}.${msg}:${pSpec.require_right ?? "none"}->${nSpec.require_right ?? "none"}`);
      }
      if ((pSpec.transitions?.length ?? 0) === 0 && (nSpec.transitions?.length ?? 0) > 0) tightening = true;
    }
    for (const [sub, nSub] of Object.entries(nCell.subscribes).sort(([a], [b]) => cmpStr(a, b))) {
      const pSub = pCell.subscribes[sub];
      if (pSub === undefined) {
        additiveSurface = true;
        continue;
      }
      if (jcsStr(pSub.schema) !== jcsStr(nSub.schema)) loosening = true;
      if (pSub.require_clean && !nSub.require_clean) {
        loosening = true;
        authority.push(`taint_relaxed:${cid}.${sub}`);
      }
      if (!pSub.require_clean && nSub.require_clean) {
        tightening = true;
        authority.push(`taint_tightened:${cid}.${sub}`);
      }
    }
  }
  const resIds = [...new Set([...Object.keys(prevRes), ...Object.keys(next.resources)])].sort(cmpStr);
  for (const rid of resIds) {
    const p = prevRes[rid];
    const n = next.resources[rid];
    if (p === undefined && n !== undefined) {
      additiveSurface = true;
      loosening = prev !== null;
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
      loosening = true;
      egress.push(`endpoint:${rid}:${p.http.baseUrlRef}->${n.http.baseUrlRef}`);
    }
    const od = setDelta(Object.keys(p.operations), Object.keys(n.operations));
    if (od.added.length > 0) {
      loosening = true;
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
    if (jcsStr(p.webhook ?? null) !== jcsStr(n.webhook ?? null)) {
      if (n.webhook === undefined) {
        tightening = true;
        egress.push(`-webhook:${rid}`);
      } else {
        loosening = true;
        egress.push(`webhook:${rid}`);
      }
    }
  }
  return { authority: [...authority].sort(cmpStr), egress: [...egress].sort(cmpStr), loosening, tightening, additiveSurface };
}

export const checkGoldenDiffCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly Diagnostic[] =>
  diffGoldenNames(prevRegistry, nextRegistry).map((name) =>
    createDiagnostic("E_APPROVAL_REQUIRED", `golden fixture ${name} modified or removed`, "caller", undefined, undefined, "capcli apply"),
  );

export function classifyBundleDiffCore(prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): ChangeClass {
  if (prevRegistry === null) return "additive_surface";
  if (
    Object.entries(prevRegistry.cells).some(
      ([id, prev]) => nextRegistry.cells[id] === undefined || (!prev.retired && nextRegistry.cells[id]?.retired === true),
    )
  )
    return "retire";
  if (diffGoldenNames(prevRegistry, nextRegistry).length > 0) return "golden_edit";
  const delta = analyzeDelta(prevRegistry, nextRegistry);
  if (delta.loosening) return "loosening";
  if (delta.tightening) return "tightening";
  return delta.additiveSurface ? "additive_surface" : "additive_test";
}

export const computeChangedCellIdsCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly string[] => {
  const prevCells = prevRegistry?.cells ?? {};
  return [...new Set([...Object.keys(prevCells), ...Object.keys(nextRegistry.cells)])].sort(cmpStr).filter((id) => {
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
    golden_changed: diffGoldenNames(prevRegistry, nextRegistry),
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
