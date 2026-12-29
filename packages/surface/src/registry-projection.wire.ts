import type { EngineStore } from "@capcli/engine";
import { readActiveRegistry } from "@capcli/engine";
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
import { loadStagedBundle } from "@capcli/governance";
import type { ServerProjection, StatusCommandOptions, VerbResult } from "@capcli/protocol";
import {
  type AuthenticatedPermit,
  CapcliDomainError,
  type CapsResult,
  DiagCode,
  createCapcliError,
  extractErrCode,
} from "@capcli/protocol";
import { readLatestBundleSha } from "./bundle.wire.js";
import { createSurfaceBusClient } from "./bus-client.wire.js";
import { projectCaps, projectDrift, serverHealthFlagsCore } from "./caps-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import type { CoveragePermitInput } from "./projection.types.js";
import { listPendingAppliesForSurface } from "./store.wire.js";

function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
}

export function resolveForPermit(store: EngineStore, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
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

function healthErrorText(err: unknown): string {
  const code = err instanceof CapcliDomainError ? err.diagnostic.code : extractErrCode(err);
  const message = err instanceof Error ? err.message : String(err);
  return code !== undefined && !message.startsWith(code) ? `${code}: ${message}` : message;
}

function degradedServerEntry(id: string, commitSeq: number, err: unknown): ServerProjection {
  return {
    id,
    status: "down",
    lag_commit_seq: commitSeq,
    quarantined_count: 0,
    degraded: true,
    health_error: healthErrorText(err),
  };
}

function configuredServerIds(store: EngineStore): { readonly ids: readonly string[]; readonly configError?: unknown } {
  try {
    const configured = readInstanceConfig(store).servers;
    return { ids: [...new Set(["io", "sql_view", ...configured.map((server) => server.id)])] };
  } catch (err) {
    return { ids: ["io", "sql_view"], configError: err };
  }
}

export async function readServerProjections(store: EngineStore, supervisor?: ServerSupervisor): Promise<readonly ServerProjection[]> {
  const meta = readRuntimeMeta(store);
  if (supervisor !== undefined) {
    try {
      return await supervisor.projections();
    } catch (err) {
      return configuredServerIds(store).ids.map((id) => degradedServerEntry(id, meta.commit_seq, err));
    }
  }
  const { ids, configError } = configuredServerIds(store);
  let bus: ReturnType<typeof createSurfaceBusClient>;
  try {
    bus = createSurfaceBusClient(deriveStateDirFromDbPathCore(store.dbPath), 500);
  } catch (err) {
    return ids.map((id) => degradedServerEntry(id, meta.commit_seq, err));
  }
  return Promise.all(
    ids.map(async (id): Promise<ServerProjection> => {
      try {
        const health = await bus.health({ server_id: id });
        const { quarantined, degraded } = serverHealthFlagsCore(health);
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
          ...(configError !== undefined ? { health_error: healthErrorText(configError) } : {}),
        };
      } catch (err) {
        return degradedServerEntry(id, meta.commit_seq, err);
      }
    }),
  );
}

export async function buildCapsSnapshot(
  store: EngineStore,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: StatusCommandOptions,
  supervisor?: ServerSupervisor,
  limit?: number,
): Promise<{ readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string }> {
  const meta = readRuntimeMeta(store);
  const registry = readActiveRegistry(store);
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
  store: EngineStore,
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

export function runDriftProjection(store: EngineStore, stateDir: string, auth: AuthenticatedPermit): VerbResult {
  if (!matchPermitRightCore(auth.rights, "view:drift") && !matchPermitRightCore(auth.rights, "verify"))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:drift" });
  const active = readActiveRegistry(store);
  const bundlesDir = `${stateDir}/public/bundles`;
  const latestSha = readLatestBundleSha(bundlesDir);
  const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha, readInstanceConfig(store).env).registry : null;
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
