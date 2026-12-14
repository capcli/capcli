import { executeViewQuery, openEngineStore, readActiveBundle, runColdCellWorker, runColdUpcastWorker } from "@capcli/engine";
import {
  CapcliDomainError,
  type CellFixtureTurn,
  type Diagnostic,
  type EngineStoreHandle,
  type RegistryJson,
  type RegistryViewEntry,
  type SchemaNode,
  type StagedBundleArtifact,
  type SystemLimits,
  type VerifyOptions,
  type VerifyStageResult,
  createCapcliError,
} from "@capcli/protocol";
import { canonicalizeEnvelope } from "@capcli/sdk";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore, parseRegistryJsonCore } from "./contracts.core";
import { checkGoldenDiffCore } from "./diff.core";
import { createScenarioHarnessCore } from "./scenario-run.core";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
import { collectPendingUpcasts } from "./upcast.wire";
import { cloneSnapshotFileAdapter, nowMsGovAdapter } from "./verify.adapter";
import {
  assertFixtureExpectEffectsCore,
  assertViewTenantIsolationCore,
  buildFixturePrefetchedViewsCore,
  buildViewDefinitionCore,
  buildViewTestParamsCore,
  checkSafeRetireCore,
  resolveFixturePartitionKeyCore,
} from "./verify.core";
import type { ExtractedBundleArtifacts, StagedCellModuleEntry } from "./verify.types";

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

export function proveWorkspaceViews(artifacts: ExtractedBundleArtifacts): {
  readonly provenViews: Readonly<Record<string, RegistryViewEntry>>;
  readonly stage: VerifyStageResult;
} {
  const start = nowMsGovAdapter();
  const stateSchemas = buildStateSchemas(artifacts);
  const provenViews: Record<string, RegistryViewEntry> = {};
  const diagnostics: Diagnostic[] = [];
  for (const [viewId, viewSpec] of Object.entries(artifacts.views)) {
    try {
      provenViews[viewId] = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
    } catch (err) {
      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
      diagnostics.push(diag);
    }
  }
  return { provenViews, stage: { stage: "views", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics } };
}

export function runViewsIsolationStage(
  snapStore: EngineStoreHandle,
  provenViews: Readonly<Record<string, RegistryViewEntry>>,
  viewProofStage: VerifyStageResult,
  artifacts: ExtractedBundleArtifacts,
): VerifyStageResult {
  const start = nowMsGovAdapter();
  const diagnostics = [...viewProofStage.diagnostics];
  for (const [viewId, entry] of Object.entries(provenViews)) {
    const viewSpec = artifacts.views[viewId];
    if (viewSpec === undefined) continue;
    try {
      const def = buildViewDefinitionCore(viewId, viewSpec.sql, entry);
      const params = buildViewTestParamsCore(entry);
      const resA = executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params });
      const resB = executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params });
      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
    } catch (err) {
      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
      diagnostics.push(diag);
    }
  }
  return {
    stage: "views",
    ok: diagnostics.length === 0,
    duration_ms: viewProofStage.duration_ms + (nowMsGovAdapter() - start),
    diagnostics,
  };
}

async function runFixtureDeterminism(
  stagingDir: string,
  mod: StagedCellModuleEntry["module"],
  fix: CellFixtureTurn,
  limits: SystemLimits,
): Promise<readonly Diagnostic[]> {
  const ver = fix.schemaVer ?? mod.manifest.schema_ver;
  const needsUpcast = ver < mod.manifest.schema_ver;
  const stateVal =
    needsUpcast && fix.state !== null
      ? (
          await runColdUpcastWorker(
            stagingDir,
            { kind: "state", from_ver: ver, to_ver: mod.manifest.schema_ver, value: fix.state },
            limits.timeout_ms,
          )
        ).value
      : fix.state;
  const payloadVal = needsUpcast
    ? (
        await runColdUpcastWorker(
          stagingDir,
          { kind: "signal", from_ver: ver, to_ver: mod.manifest.schema_ver, message: fix.message, value: fix.payload },
          limits.timeout_ms,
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
  const runA = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
  const runB = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
  if (canonicalizeEnvelope(runA) !== canonicalizeEnvelope(runB)) {
    return [createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic];
  }
  return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
}

export async function runDeterminismStage(stagingDir: string, artifacts: ExtractedBundleArtifacts): Promise<VerifyStageResult> {
  const start = nowMsGovAdapter();
  const diagnostics: Diagnostic[] = [];
  for (const cellEntry of Object.values(artifacts.cellModules)) {
    for (const fix of cellEntry.module.fixtures) {
      diagnostics.push(...(await runFixtureDeterminism(stagingDir, cellEntry.module, fix, artifacts.systemManifest.limits)));
    }
  }
  return { stage: "determinism", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
}

function runBundleScenarios(snapPath: string, stagingDir: string, artifacts: ExtractedBundleArtifacts): readonly Diagnostic[] {
  const startMs = nowMsGovAdapter();
  const diagnostics: Diagnostic[] = [];
  for (const [idx, spec] of artifacts.scenarios.entries()) {
    const isolatedPath = cloneSnapshotFileAdapter(snapPath, stagingDir, `scenario_${idx}`);
    const store = openEngineStore(isolatedPath);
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

export async function runSnapshotAndTailStages(
  store: EngineStoreHandle,
  snapStore: EngineStoreHandle,
  stagingDir: string,
  snapPath: string,
  staged: StagedBundleArtifact,
  artifacts: ExtractedBundleArtifacts,
): Promise<readonly VerifyStageResult[]> {
  const snapStart = nowMsGovAdapter();
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
  const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry)];
  await collectPendingUpcasts(snapStore, stagingDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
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
