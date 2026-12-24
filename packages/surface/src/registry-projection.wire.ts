import {
  inspectPermitRow,
  listPendingAppliesRows,
  matchPermitRightCore,
  readActiveRegistryJson,
  readCellSummaries,
  readResourceAmbiguousCount,
  readRuntimeMeta,
} from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import type { VerbResult } from "@capcli/protocol";
import { type AuthenticatedPermit, type CapsResult, DiagCode, type EngineStoreHandle, createCapcliError } from "@capcli/protocol";
import { projectCaps, projectDrift } from "./caps-projection.core.js";
import { readLatestBundleDirAdapter } from "./fs-bundle.adapter.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import type { CoveragePermitInput } from "./projection.types.js";
import type { VerbCommandOptions } from "./surface.types.js";

function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
}

export function resolveForPermit(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  forPermitId: string | undefined,
): CoveragePermitInput {
  if (forPermitId === undefined || forPermitId === auth.id) return toCoveragePermit(auth);
  if (auth.principal !== "human") {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `--for ${forPermitId} requires human principal` });
  }
  const row = inspectPermitRow(store, forPermitId);
  if (row === null) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `permit ${forPermitId} not found` });
  if (auth.scope_key !== "*" && row.scope_key !== auth.scope_key) {
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `permit ${forPermitId} outside scope` });
  }
  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights: row.rights };
}

export function buildCapsSnapshot(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: VerbCommandOptions,
  limit?: number,
): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
  const meta = readRuntimeMeta(store);
  const registry = readActiveRegistryJson(store);
  const liveCells = readCellSummaries(store, scopeKey);
  const ambiguousByRes = readResourceAmbiguousCount(store, null, scopeKey);
  const pending = auth.scope_key === "*" ? listPendingAppliesRows(store, "pending") : [];
  const caps = projectCaps({
    registry,
    permit: toCoveragePermit(auth),
    liveCells,
    ambiguousByResource: ambiguousByRes,
    pendingApplies: pending,
    opts: { attentionOnly: Boolean(opts.attention), sliceCell: opts.sliceCell, sessionId: opts.session, scopeKey, limit },
    matchRight: matchPermitRightCore,
  });
  return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
}

export function runCapsProjection(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: VerbCommandOptions,
): VerbResult {
  const { caps } = buildCapsSnapshot(store, auth, scopeKey, opts);
  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
  return { verb: "status", stateModified: false, data: toJcsObjectCore(caps), presentation: { kind: "caps", value: caps }, nextCommand };
}

export function runDriftProjection(store: EngineStoreHandle, stateDir: string, auth: AuthenticatedPermit): VerbResult {
  if (!matchPermitRightCore(auth.rights, "view:drift") && !matchPermitRightCore(auth.rights, "verify"))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:drift" });
  const active = readActiveRegistryJson(store);
  const bundlesDir = `${stateDir}/public/bundles`;
  const latestSha = readLatestBundleDirAdapter(bundlesDir);
  const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha).registry : null;
  const entries = projectDrift(candidate, active);
  return {
    verb: "status",
    stateModified: false,
    data: toJcsObjectCore({ entries }),
    presentation: { kind: "drift", value: entries },
    nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps",
  };
}
