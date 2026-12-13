import {
  CapcliDomainError,
  type Diagnostic,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryJson,
  type RegistryViewEntry,
  type SchemaNode,
  type StagedBundleArtifact,
  type VerifyOptions,
  type VerifyStageResult,
  createCapcliError,
} from "@capcli/contracts";
import {
  executeViewQuery,
  openEngineStore,
  readActiveBundle,
  readPendingUpcastCells,
  readPendingUpcastSignals,
  runColdCellWorker,
  runColdUpcastWorker,
} from "@capcli/engine";
import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore, parseRegistryJsonCore } from "./contracts.core";
import { checkGoldenDiffCore } from "./diff.core";
import { createScenarioHarnessCore } from "./scenario-run.core";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
import { nowMsGovAdapter } from "./verify.adapter";
import {
  assertFixtureExpectEffectsCore,
  assertViewTenantIsolationCore,
  buildFixturePrefetchedViewsCore,
  buildViewDefinitionCore,
  buildViewTestParamsCore,
  checkSafeRetireCore,
  extractTargetCellAndMessageCore,
  resolveFixturePartitionKeyCore,
} from "./verify.core";
import type { ExtractedBundleArtifacts } from "./verify.types";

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
  const diagnostics: Diagnostic[] = [];
  for (const [viewId, viewSpec] of Object.entries(artifacts.views)) {
    try {
      const proven = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
      if (snapStore === null) continue;
      const def = buildViewDefinitionCore(viewId, viewSpec.sql, proven);
      const params = buildViewTestParamsCore(proven);
      const resA = executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params });
      const resB = executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params });
      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
    } catch (err) {
      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
      diagnostics.push(diag);
    }
  }
  return { stage: "views", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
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
          partition_key: resolveFixturePartitionKeyCore(mod.manifest, fix),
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
      const effectDiags = assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
      if (effectDiags.length > 0) {
        return { stage: "determinism", ok: false, duration_ms: nowMsGovAdapter() - start, diagnostics: effectDiags };
      }
    }
  }
  return { stage: "determinism", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
}

function runBundleScenarios(snapPath: string, stagingDir: string, artifacts: ExtractedBundleArtifacts): readonly Diagnostic[] {
  const startMs = nowMsGovAdapter();
  const diagnostics: Diagnostic[] = [];
  for (const spec of artifacts.scenarios) {
    const store = openEngineStore(snapPath);
    try {
      spec.run(createScenarioHarnessCore(store, stagingDir, artifacts, spec.scopeKey, startMs));
    } catch (err) {
      const diag =
        err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_SCENARIO", String(err), "cell").diagnostic;
      diagnostics.push(diag);
    } finally {
      store.close();
    }
  }
  return diagnostics;
}

async function dryRunSnapshotUpcasters(
  snapStore: EngineStoreHandle,
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
): Promise<void> {
  for (const row of readPendingUpcastCells(snapStore)) {
    const mod = artifacts.cellModules[row.cellType]?.module;
    if (mod === undefined || row.schemaVer >= mod.manifest.schema_ver) continue;
    const rawJson = parseJcs(row.jsonState);
    if (rawJson === null) continue;
    await runColdUpcastWorker(
      stagingDir,
      { kind: "state", from_ver: row.schemaVer, to_ver: mod.manifest.schema_ver, value: rawJson },
      FROZEN_LIMITS.TIMEOUT_MS,
    );
  }
  for (const sig of readPendingUpcastSignals(snapStore)) {
    const parsedTarget = extractTargetCellAndMessageCore(sig.target);
    const mod = artifacts.cellModules[parsedTarget.cellId]?.module;
    if (mod === undefined || sig.schemaVer >= mod.manifest.schema_ver) continue;
    const rawJson = parseJcs(sig.payloadRef);
    if (rawJson === null) continue;
    await runColdUpcastWorker(
      stagingDir,
      { kind: "signal", from_ver: sig.schemaVer, to_ver: mod.manifest.schema_ver, message: parsedTarget.msgName, value: rawJson },
      FROZEN_LIMITS.TIMEOUT_MS,
    );
  }
}

export async function runSnapshotAndTailStages(
  store: EngineStoreHandle,
  stagingDir: string,
  snapPath: string,
  staged: StagedBundleArtifact,
  artifacts: ExtractedBundleArtifacts,
): Promise<readonly VerifyStageResult[]> {
  const snapStart = nowMsGovAdapter();
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
  const snapStore = openEngineStore(snapPath);
  const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry)];
  try {
    await dryRunSnapshotUpcasters(snapStore, stagingDir, artifacts);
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
  const scenRunDiags = runBundleScenarios(snapPath, stagingDir, artifacts);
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
