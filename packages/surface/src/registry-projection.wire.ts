import {
  inspectPermitRow,
  matchPermitRightCore,
  readAmbiguousIoCountsByResource,
  readCellCounts,
  readInstanceConfig,
  readRuntimeMeta,
} from "@capcli/engine";
import { loadStagedBundle, parseRegistryJsonCore } from "@capcli/governance";
import { type AuthenticatedPermit, type CapsResult, DiagCode, createCapcliError } from "@capcli/protocol";
import { readLatestBundleSha } from "./bundle.wire.js";
import { type CapsServerEntry, projectCaps, projectDrift } from "./caps-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import type { CoveragePermitInput } from "./projection.types.js";
import { getActiveSupervisor } from "./server-supervisor.wire.js";
import { type SurfaceStore, listPendingAppliesForSurface, readActiveRegistryJson } from "./store.wire.js";
import type { StatusCommandOptions, VerbResult } from "./surface.types.js";

function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
}

export function resolveForPermit(store: SurfaceStore, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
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
  store: SurfaceStore,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: StatusCommandOptions,
  limit?: number,
): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
  const meta = readRuntimeMeta(store);
  const registry = readActiveRegistryJson(store);
  const liveCells = readCellCounts(store, scopeKey);
  const ambiguousByRes = readAmbiguousIoCountsByResource(store, null, scopeKey);
  const pending = auth.scope_key === "*" ? listPendingAppliesForSurface(store) : [];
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

/** Per-server `{id,status,lag_commit_seq,quarantined_count,degraded}` for caps. */
export async function readServerProjections(store: SurfaceStore, stateDir?: string): Promise<readonly CapsServerEntry[]> {
  const supervisor = getActiveSupervisor(stateDir);
  if (supervisor !== undefined) return supervisor.projections();
  const meta = readRuntimeMeta(store);
  let configured: readonly { readonly id: string }[] = [];
  try {
    configured = readInstanceConfig(store).servers;
  } catch {
    configured = [];
  }
  return [
    { id: "io", status: "down", lag_commit_seq: meta.commit_seq, quarantined_count: 0, degraded: false },
    { id: "sql_view", status: "down", lag_commit_seq: meta.commit_seq, quarantined_count: 0, degraded: false },
    { id: "gov", status: "down", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
    { id: "surface", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
    ...configured.map(
      (server): CapsServerEntry => ({
        id: server.id,
        status: "down",
        lag_commit_seq: meta.commit_seq,
        quarantined_count: 0,
        degraded: false,
      }),
    ),
  ];
}

export function runCapsProjection(
  store: SurfaceStore,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: StatusCommandOptions,
): VerbResult {
  const { caps } = buildCapsSnapshot(store, auth, scopeKey, opts);
  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
  return {
    ok: true,
    verb: "status",
    stateModified: false,
    data: toJcsObjectCore(caps),
    presentation: { kind: "caps", value: caps },
    nextCommand,
  };
}

export function runDriftProjection(store: SurfaceStore, stateDir: string, auth: AuthenticatedPermit): VerbResult {
  if (!matchPermitRightCore(auth.rights, "view:drift") && !matchPermitRightCore(auth.rights, "verify"))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:drift" });
  const active = readActiveRegistryJson(store);
  const bundlesDir = `${stateDir}/public/bundles`;
  const latestSha = readLatestBundleSha(bundlesDir);
  const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha, parseRegistryJsonCore).registry : null;
  const entries = projectDrift(candidate, active);
  return {
    ok: true,
    verb: "status",
    stateModified: false,
    data: toJcsObjectCore({ entries }),
    presentation: { kind: "drift", value: entries },
    nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps",
  };
}
