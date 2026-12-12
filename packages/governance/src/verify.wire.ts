import {
  type EngineStoreHandle,
  createBackupSnapshot,
  executeViewQuery,
  openEngineStore,
  readAppliedBundle,
  readRuntimeMeta,
  runColdCellWorker,
  runColdUpcastWorker,
} from "@capcli/engine";
import { FROZEN_LIMITS, type RegistryJson, type RegistryViewEntry, type SchemaNode, createCapcliError } from "@capcli/protocol";
import { canonicalizeEnvelope } from "@capcli/sdk";
import { nowMsGovAdapter } from "./apply.adapter";
import { buildBundleMetadata, stageArchiveToDir } from "./bundle.wire";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore, parseRegistryJsonCore } from "./contracts.core";
import { assembleVerifyReportCore, buildFixturePrefetchedViewsCore, checkGoldenDiffCore } from "./diff.core";
import { validateResourceSpecCore } from "./openapi.core";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { typecheckBundleSources, verifyCellAstAndCeilings } from "./ts-host.wire";
import { extractStagedArtifactsAdapter, runSnapshotUpcastDryRunAdapter, runVerifyScenariosAdapter } from "./verify.adapter";
import type {
  ExtractedBundleArtifacts,
  SourceArchive,
  StagedBundleArtifact,
  VerifyOptions,
  VerifyReport,
  VerifyStageResult,
} from "./verify.types";

export function verifyViewSql(viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): RegistryViewEntry {
  return parseAndProveViewSqlCore(viewId, sqlText, stateSchemas);
}

function runCompileStage(
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  options: VerifyOptions,
): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
  const start = nowMsGovAdapter();
  const diagnostics = [...typecheckBundleSources(stagingDir, options.tsLibDir ?? "")];
  const inferredRights: Record<string, readonly string[]> = {};
  for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
    const res = verifyCellAstAndCeilings(
      cellEntry.filePath,
      cellEntry.sourceText,
      cellEntry.module.manifest,
      cellEntry.libFileLocs,
      cellEntry.workerBundleBytes,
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

async function runDeterminismStage(stagingDir: string, artifacts: ExtractedBundleArtifacts): Promise<VerifyStageResult> {
  const start = nowMsGovAdapter();
  for (const cellEntry of Object.values(artifacts.cellModules)) {
    const mod = cellEntry.module;
    for (const fix of mod.fixtures) {
      const ver = fix.schemaVer ?? mod.manifest.schema_ver;
      if (ver < mod.manifest.schema_ver) {
        if (fix.state !== null) {
          await runColdUpcastWorker(
            stagingDir,
            { kind: "state", from_ver: ver, to_ver: mod.manifest.schema_ver, value: fix.state },
            FROZEN_LIMITS.TIMEOUT_MS,
          );
        }
        await runColdUpcastWorker(
          stagingDir,
          { kind: "signal", from_ver: ver, to_ver: mod.manifest.schema_ver, message: fix.message, value: fix.payload },
          FROZEN_LIMITS.TIMEOUT_MS,
        );
      }
      const input = {
        state: fix.state,
        message: fix.message,
        payload: fix.payload,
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
        throw createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell");
      }
    }
  }
  return { stage: "determinism", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
}

function runViewsAndResourcesStage(
  store: EngineStoreHandle,
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
): readonly VerifyStageResult[] {
  const resStart = nowMsGovAdapter();
  for (const res of artifacts.resources) validateResourceSpecCore(res);
  const resStage: VerifyStageResult = { stage: "resources", ok: true, duration_ms: nowMsGovAdapter() - resStart, diagnostics: [] };
  const viewStart = nowMsGovAdapter();
  const stateSchemas: Record<string, SchemaNode> = {};
  for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
    if (cellEntry.module.manifest.state_schema !== null) stateSchemas[cellId] = cellEntry.module.manifest.state_schema;
  }
  const snap = createBackupSnapshot(store, stagingDir);
  const snapStore = openEngineStore(snap.filePath);
  try {
    for (const [viewId, viewSpec] of Object.entries(artifacts.views)) {
      const proven = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
      const volatileCols = proven.columns.filter((c) => c.field_class === "volatile" || c.field_class === "noise").map((c) => c.name);
      const def = {
        id: viewId,
        sql: viewSpec.sql,
        keyCol: proven.key_col,
        optionalParams: proven.optional_params,
        fenceCols: proven.fence_cols,
        volatileCols,
      };
      executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params: {} });
      executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params: {} });
    }
    runSnapshotUpcastDryRunAdapter(snapStore, stagingDir, artifacts);
  } finally {
    snapStore.close();
  }
  return [resStage, { stage: "views", ok: true, duration_ms: nowMsGovAdapter() - viewStart, diagnostics: [] }];
}

function runTailStages(
  store: EngineStoreHandle,
  stagingDir: string,
  staged: StagedBundleArtifact,
  artifacts: ExtractedBundleArtifacts,
): readonly VerifyStageResult[] {
  const snapStart = nowMsGovAdapter();
  const snapStage: VerifyStageResult = { stage: "snapshot", ok: true, duration_ms: nowMsGovAdapter() - snapStart, diagnostics: [] };
  const scenStart = nowMsGovAdapter();
  runVerifyScenariosAdapter(stagingDir, artifacts, nowMsGovAdapter());
  const scenDiags = [...checkRefReachabilityCore(staged.registry), ...detectNearDuplicateCellsCore(staged.registry)];
  const scenStage: VerifyStageResult = {
    stage: "scenarios",
    ok: scenDiags.length === 0,
    duration_ms: nowMsGovAdapter() - scenStart,
    diagnostics: scenDiags,
  };
  const meta = readRuntimeMeta(store);
  const prevBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
  const goldDiags = checkGoldenDiffCore(prevRegistry, staged.registry);
  const goldStage: VerifyStageResult = { stage: "surface_golden", ok: goldDiags.length === 0, duration_ms: 0, diagnostics: goldDiags };
  return [snapStage, scenStage, goldStage];
}

export async function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
  const stagingDir = stageArchiveToDir(archive);
  const artifacts = extractStagedArtifactsAdapter(stagingDir, options.sliceCell);
  const compiled = runCompileStage(stagingDir, artifacts, options);
  const viewEntries: Record<string, RegistryViewEntry> = {};
  for (const [viewId, viewSpec] of Object.entries(artifacts.views)) viewEntries[viewId] = viewSpec.entry;
  const resourceIds = artifacts.resources.map((r) => r.id);
  const staged = buildBundleMetadata(
    archive,
    stagingDir,
    artifacts.registryCells,
    viewEntries,
    resourceIds,
    artifacts.cellJsFiles,
    artifacts.vaultRefs,
  );
  if (options.fast || options.contractsOnly) {
    return assembleVerifyReportCore(staged, [compiled.stage], options.inferRights ? compiled.inferredRights : undefined);
  }
  const detStage = await runDeterminismStage(stagingDir, artifacts);
  const midStages = runViewsAndResourcesStage(store, stagingDir, artifacts);
  const tailStages = runTailStages(store, stagingDir, staged, artifacts);
  return assembleVerifyReportCore(
    staged,
    [compiled.stage, detStage, ...midStages, ...tailStages],
    options.inferRights ? compiled.inferredRights : undefined,
  );
}
