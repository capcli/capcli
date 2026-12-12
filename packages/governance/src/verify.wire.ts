import {
  type EngineStoreHandle,
  executeViewQuery,
  openEngineStore,
  readAppliedBundle,
  readRuntimeMeta,
  runColdCellWorker,
  runColdUpcastWorker,
} from "@capcli/engine";
import { FROZEN_LIMITS, type RegistryJson, type RegistryViewEntry, type SchemaNode, createCapcliError } from "@capcli/protocol";
import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore, parseRegistryJsonCore } from "./contracts.core";
import { checkGoldenDiffCore } from "./diff.core";
import { runBundleScenarios } from "./scenario-run.wire";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
import { nowMsGovAdapter, readSnapshotPendingRowsAdapter } from "./verify.adapter";
import { buildFixturePrefetchedViewsCore, checkSafeRetireCore } from "./verify.core";
import type { ExtractedBundleArtifacts, StagedBundleArtifact, VerifyOptions, VerifyStageResult } from "./verify.types";

export function verifyViewSql(viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): RegistryViewEntry {
  return parseAndProveViewSqlCore(viewId, sqlText, stateSchemas);
}

export function runCompileStage(
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
  const start = nowMsGovAdapter();
  const diagnostics = [...typecheckBundleSources(stagingDir, options.tsLibDir ?? ""), ...verifyLibCeilings(artifacts.libFileLocs)];
  const inferredRights: Record<string, readonly string[]> = {};
  for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
    const res = verifyCellAstAndCeilings(
      cellEntry.filePath,
      cellEntry.sourceText,
      cellEntry.module.manifest,
      cellEntry.workerBundleBytes,
      artifacts.systemManifest.limits.max_indexes,
      options.sliceCell,
    );
    diagnostics.push(...res.diagnostics);
    if (options.inferRights) inferredRights[cellId] = res.inferredRights;
  }
  return {
    stage: { stage: "compile_ast", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics },
    inferredRights,
  };
}

function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string, SchemaNode> {
  const out: Record<string, SchemaNode> = {};
  for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
    if (cellEntry.module.manifest.state_schema !== null) out[cellId] = cellEntry.module.manifest.state_schema;
  }
  return out;
}

export function runViewsStage(snapStore: EngineStoreHandle | null, artifacts: ExtractedBundleArtifacts): VerifyStageResult {
  const start = nowMsGovAdapter();
  const stateSchemas = buildStateSchemas(artifacts);
  for (const [viewId, viewSpec] of Object.entries(artifacts.views)) {
    const proven = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
    if (snapStore === null) continue;
    const volatileCols = proven.columns.filter((c) => c.field_class === "volatile" || c.field_class === "noise").map((c) => c.name);
    const def = {
      id: viewId,
      sql: viewSpec.sql,
      keyCol: proven.key_col,
      keyCell: proven.key_cell,
      priorityCol: proven.priority_col,
      optionalParams: proven.optional_params,
      fenceCols: proven.fence_cols,
      volatileCols,
    };
    executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params: {} });
    executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params: {} });
  }
  return { stage: "views", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
}

export async function runDeterminismStage(stagingDir: string, artifacts: ExtractedBundleArtifacts): Promise<VerifyStageResult> {
  const start = nowMsGovAdapter();
  for (const cellEntry of Object.values(artifacts.cellModules)) {
    const mod = cellEntry.module;
    for (const fix of mod.fixtures) {
      const ver = fix.schemaVer ?? mod.manifest.schema_ver;
      const stateVal =
        ver < mod.manifest.schema_ver && fix.state !== null
          ? (
              await runColdUpcastWorker(
                stagingDir,
                { kind: "state", from_ver: ver, to_ver: mod.manifest.schema_ver, value: fix.state },
                FROZEN_LIMITS.TIMEOUT_MS,
              )
            ).value
          : fix.state;
      const payloadVal =
        ver < mod.manifest.schema_ver
          ? (
              await runColdUpcastWorker(
                stagingDir,
                { kind: "signal", from_ver: ver, to_ver: mod.manifest.schema_ver, message: fix.message, value: fix.payload },
                FROZEN_LIMITS.TIMEOUT_MS,
              )
            ).value
          : fix.payload;
      const input = {
        state: stateVal,
        message: fix.message,
        payload: payloadVal,
        prefetched_views: buildFixturePrefetchedViewsCore(fix.prefetched),
        ctx: {
          ts: fix.ts ?? 0,
          scope_key: "*",
          taint: fix.taint ?? "clean",
          corr_id: fix.name,
          epoch: 1,
          partition_key: "_",
          permit_id: "verify",
          signal_id: fix.name,
        },
      } as const;
      const runA = await runColdCellWorker(stagingDir, input, FROZEN_LIMITS.TIMEOUT_MS, FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES, []);
      const runB = await runColdCellWorker(stagingDir, input, FROZEN_LIMITS.TIMEOUT_MS, FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES, []);
      if (canonicalizeEnvelope(runA) !== canonicalizeEnvelope(runB)) {
        return {
          stage: "determinism",
          ok: false,
          duration_ms: nowMsGovAdapter() - start,
          diagnostics: [
            createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic,
          ],
        };
      }
    }
  }
  return { stage: "determinism", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
}

export async function runSnapshotAndTailStages(
  store: EngineStoreHandle,
  stagingDir: string,
  snapPath: string,
  staged: StagedBundleArtifact,
  artifacts: ExtractedBundleArtifacts,
): Promise<readonly VerifyStageResult[]> {
  const snapStart = nowMsGovAdapter();
  const meta = readRuntimeMeta(store);
  const prevBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
  const snapStore = openEngineStore(snapPath);
  const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry)];
  try {
    const pendingRows = readSnapshotPendingRowsAdapter(snapStore);
    for (const row of pendingRows) {
      const mod = artifacts.cellModules[row.cellType]?.module;
      if (mod === undefined) continue;
      const rawJson = parseJcs(row.jsonState);
      if (rawJson === null) continue;
      await runColdUpcastWorker(
        stagingDir,
        { kind: "state", from_ver: row.schemaVer, to_ver: mod.manifest.schema_ver, value: rawJson },
        FROZEN_LIMITS.TIMEOUT_MS,
      );
    }
  } finally {
    snapStore.close();
  }
  const snapStage: VerifyStageResult = {
    stage: "snapshot",
    ok: snapDiags.length === 0,
    duration_ms: nowMsGovAdapter() - snapStart,
    diagnostics: snapDiags,
  };
  const scenStart = nowMsGovAdapter();
  const scenRunDiags = await runBundleScenarios(snapPath, stagingDir, artifacts);
  const scenDiags = [...scenRunDiags, ...checkRefReachabilityCore(staged.registry), ...detectNearDuplicateCellsCore(staged.registry)];
  const scenStage: VerifyStageResult = {
    stage: "scenarios",
    ok: scenDiags.length === 0,
    duration_ms: nowMsGovAdapter() - scenStart,
    diagnostics: scenDiags,
  };
  const goldDiags = checkGoldenDiffCore(prevRegistry, staged.registry);
  const goldStage: VerifyStageResult = { stage: "surface_golden", ok: goldDiags.length === 0, duration_ms: 0, diagnostics: goldDiags };
  return [snapStage, scenStage, goldStage];
}
