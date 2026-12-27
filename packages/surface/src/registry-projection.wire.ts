import {
  type ServerSupervisor,
  deriveStateDirFromDbPathCore,
  inspectPermitRow,
  matchPermitRightCore,
  readAmbiguousIoCountsByResource,
  readCellCounts,
  readInstanceConfig,
  readRuntimeMeta,
} from "@capcli/engine";
import { loadStagedBundle, parseRegistryJsonCore } from "@capcli/governance";
import { type AuthenticatedPermit, type CapsResult, DiagCode, type ServerProjection, createCapcliError } from "@capcli/protocol";
import { join } from "@capcli/runtime";
import { readLatestBundleSha } from "./bundle.wire.js";
import { busSocketPath, createBusClient, readBusToken } from "./bus-client.wire.js";
import { projectCaps, projectDrift } from "./caps-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import type { CoveragePermitInput } from "./projection.types.js";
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

export async function readServerProjections(store: SurfaceStore, supervisor?: ServerSupervisor): Promise<readonly ServerProjection[]> {
  if (supervisor !== undefined) return supervisor.projections();
  const meta = readRuntimeMeta(store);
  let configured: readonly { readonly id: string; readonly kind: string }[] = [];
  try {
    configured = readInstanceConfig(store).servers;
  } catch {
    configured = [];
  }
  const ids = [...new Set(["io", "sql_view", ...configured.map((server) => server.id)])];
  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
  const bus = createBusClient({
    socketPath: busSocketPath(stateDir),
    dataDir: join(stateDir, "private", "servers", "surface"),
    ...(readBusToken(stateDir) !== undefined ? { token: readBusToken(stateDir) } : {}),
    timeoutMs: 500,
  });
  return Promise.all(
    ids.map(async (id): Promise<ServerProjection> => {
      try {
        const health = await bus.health({ server_id: id });
        const quarantined = health.quarantined_count ?? 0;
        const degraded = health.degraded === true || quarantined > 0;
        const status = health.status ?? (health.ok ? "up" : "down");
        const resolvedStatus = status === "up" && degraded ? "degraded" : status;
        return {
          id,
          status: resolvedStatus,
          lag_commit_seq: Math.max(0, meta.commit_seq - health.high_water_commit_seq),
          quarantined_count: quarantined,
          degraded,
          ...(resolvedStatus === "down" && health.last_exit_code !== undefined ? { last_exit_code: health.last_exit_code } : {}),
          ...(resolvedStatus === "down" && health.last_crash_at !== undefined ? { last_crash_at: health.last_crash_at } : {}),
        };
      } catch {
        return { id, status: "down", lag_commit_seq: meta.commit_seq, quarantined_count: 0, degraded: false };
      }
    }),
  );
}

export async function buildCapsSnapshot(
  store: SurfaceStore,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: StatusCommandOptions,
  supervisor?: ServerSupervisor,
  limit?: number,
): Promise<{ readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string }> {
  const meta = readRuntimeMeta(store);
  const registry = readActiveRegistryJson(store);
  const liveCells = readCellCounts(store, scopeKey);
  const ambiguousByRes = readAmbiguousIoCountsByResource(store, null, scopeKey);
  const pending = auth.scope_key === "*" ? listPendingAppliesForSurface(store) : [];
  const servers = await readServerProjections(store, supervisor);
  const caps = projectCaps({
    registry,
    permit: toCoveragePermit(auth),
    liveCells,
    ambiguousByResource: ambiguousByRes,
    pendingApplies: pending,
    servers,
    opts: { attentionOnly: Boolean(opts.attention), sliceCell: opts.sliceCell, sessionId: opts.session, scopeKey, limit },
    matchRight: matchPermitRightCore,
  });
  return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
}

export async function runCapsProjection(
  store: SurfaceStore,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: StatusCommandOptions,
  supervisor?: ServerSupervisor,
): Promise<VerbResult> {
  const { caps } = await buildCapsSnapshot(store, auth, scopeKey, opts, supervisor);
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
